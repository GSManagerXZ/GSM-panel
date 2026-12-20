import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { instancesApi, type InstanceListSummary, type InstanceSummary } from '../../api/instances';
import { nodesApi, type NodePluginInventory, type NodeRecord } from '../../api/nodes';
import type { NodeResourceView } from '../../api/nodeResources';
import {
  useMultiNodeResources,
  type MultiNodeResourceEntry,
} from '../../components/nodeResources/useMultiNodeResources';
import { messageOf } from '../../lib/format';
import { TASKS_RELEASED_EVENT } from '../../api/tasks';
import {
  collectAdminHealth,
  collectUserHealth,
  summarizeInstancesByNode,
  summarizeNodePlugins,
  type DashboardHealthReport,
  type NodeInstanceStats,
  type NodePluginSummary,
} from './model';

const INSTANCE_POLL_MS = 15_000;
const PLUGIN_POLL_MS = 30_000;
const MAX_INSTANCE_PAGES = 10;
const PLUGIN_CONCURRENCY = 4;

export type LoadPhase = 'idle' | 'loading' | 'ready' | 'error';

export interface UseDashboardDataOptions {
  isAdmin: boolean;
  /** 超级管理在当前模式下关心的节点列表（单节点/预览为目标节点，多节点为全部已登记节点） */
  nodes: readonly NodeRecord[];
  /** 节点名册或模式是否发生读取失败 */
  nodesHasError: boolean;
  /** 是否开启多节点卡片资源轮询；单节点全屏概览由 NodeResourceOverview 独立拉取历史时可仅拉实时状态或共用 */
  pollNodeResources: boolean;
  /** 是否拉取 24h 历史用于卡片微趋势图 */
  includeResourceHistory?: boolean;
}

export interface DashboardDataState {
  instances: InstanceSummary[];
  instancesPhase: LoadPhase;
  instancesError: string | undefined;
  instanceSummary: InstanceListSummary | undefined;
  instanceStatsOverall: NodeInstanceStats;
  instanceStatsByNodeId: Readonly<Record<string, NodeInstanceStats>>;
  pluginsByNodeId: Readonly<Record<string, NodePluginInventory | undefined>>;
  pluginSummaryByNodeId: Readonly<Record<string, NodePluginSummary>>;
  pluginErrorsByNodeId: Readonly<Record<string, string | undefined>>;
  pluginsLoading: boolean;
  resourcesByNodeId: Readonly<Record<string, MultiNodeResourceEntry>>;
  resourcesForbidden: boolean;
  health: DashboardHealthReport;
  lastRefreshedAt: number | undefined;
  refreshAll: () => void;
  refreshNodeResource: (nodeId: string) => void;
}

async function fetchAllInstances(signal: AbortSignal): Promise<{
  instances: InstanceSummary[];
  summary: InstanceListSummary;
}> {
  const first = await instancesApi.list({ page: 1, pageSize: 100 }, { signal });
  const items = [...first.instances];
  const totalPages = Math.min(first.totalPages, MAX_INSTANCE_PAGES);
  if (totalPages > 1) {
    const pages: number[] = [];
    for (let page = 2; page <= totalPages; page += 1) {
      pages.push(page);
    }
    const rest = await Promise.all(
      pages.map((page) => instancesApi.list({ page, pageSize: 100 }, { signal })),
    );
    for (const chunk of rest) {
      items.push(...chunk.instances);
    }
  }
  return { instances: items, summary: first.summary };
}

/**
 * 首页概览数据��排：
 * - 普通用户严格只拉实例列表，绝不请求节点、插件或宿主资源接口；
 * - 超级管理汇总实例列表、在线节点插件状态与多节点实时资源，页面隐藏自动暂停轮询。
 */
export function useDashboardData({
  isAdmin,
  nodes,
  nodesHasError,
  pollNodeResources,
  includeResourceHistory = true,
}: UseDashboardDataOptions): DashboardDataState {
  const [instances, setInstances] = useState<InstanceSummary[]>([]);
  const [instancesPhase, setInstancesPhase] = useState<LoadPhase>('loading');
  const [instancesError, setInstancesError] = useState<string | undefined>(undefined);
  const [instanceSummary, setInstanceSummary] = useState<InstanceListSummary | undefined>(undefined);

  const [pluginsByNodeId, setPluginsByNodeId] = useState<
    Record<string, NodePluginInventory | undefined>
  >({});
  const [pluginErrorsByNodeId, setPluginErrorsByNodeId] = useState<
    Record<string, string | undefined>
  >({});
  const [pluginsLoading, setPluginsLoading] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | undefined>(undefined);
  const [refreshToken, setRefreshToken] = useState(0);
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    const onChange = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);

  const nodeIds = useMemo(() => (isAdmin ? nodes.map((item) => item.id) : []), [isAdmin, nodes]);
  const onlineNodeIds = useMemo(
    () => (isAdmin ? nodes.filter((item) => item.status === 'online').map((item) => item.id) : []),
    [isAdmin, nodes],
  );
  const onlineIdsKey = onlineNodeIds.join('\0');

  const resources = useMultiNodeResources({
    enabled: isAdmin && pollNodeResources && nodeIds.length > 0,
    nodeIds,
    includeHistory: includeResourceHistory,
  });

  // 1. 实例全量读取与定时刷新（超级管理与普通用户均走各自权限下的 /api/v1/instances）
  useEffect(() => {
    if (!visible) {
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;

    const load = async () => {
      if (cancelled) {
        return;
      }
      controller = new AbortController();
      setInstancesPhase((prev) => (prev === 'ready' ? prev : 'loading'));
      try {
        const result = await fetchAllInstances(controller.signal);
        if (cancelled || controller.signal.aborted) {
          return;
        }
        setInstances(result.instances);
        setInstanceSummary(result.summary);
        setInstancesError(undefined);
        setInstancesPhase('ready');
        setLastRefreshedAt(Date.now());
      } catch (error: unknown) {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        setInstancesError(messageOf(error));
        setInstancesPhase('error');
      } finally {
        if (!cancelled) {
          timer = setTimeout(() => {
            void load();
          }, INSTANCE_POLL_MS);
        }
      }
    };

    void load();

    return () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      controller?.abort();
    };
  }, [refreshToken, visible]);

  // 2. 在线节点插件状态检查（仅超级管理，有界并发，离线/维护节点不发起请求）
  const pluginGen = useRef(0);
  useEffect(() => {
    const ids = onlineIdsKey === '' ? [] : onlineIdsKey.split('\0');
    if (!isAdmin || ids.length === 0) {
      setPluginsByNodeId({});
      setPluginErrorsByNodeId({});
      setPluginsLoading(false);
      return;
    }
    if (!visible) {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const loadPlugins = async () => {
      const currentGen = ++pluginGen.current;
      setPluginsLoading(true);
      const nextInventory: Record<string, NodePluginInventory | undefined> = {};
      const nextErrors: Record<string, string | undefined> = {};
      let cursor = 0;

      const worker = async () => {
        while (!cancelled && cursor < ids.length) {
          const idx = cursor;
          cursor += 1;
          const nodeId = ids[idx];
          try {
            const inv = await nodesApi.listPlugins(nodeId);
            if (!cancelled && pluginGen.current === currentGen) {
              nextInventory[nodeId] = inv;
            }
          } catch (error: unknown) {
            if (!cancelled && pluginGen.current === currentGen) {
              nextErrors[nodeId] = messageOf(error);
            }
          }
        }
      };

      const workers = Array.from(
        { length: Math.min(PLUGIN_CONCURRENCY, ids.length) },
        () => worker(),
      );
      await Promise.all(workers);

      if (cancelled || pluginGen.current !== currentGen) {
        return;
      }
      setPluginsByNodeId(nextInventory);
      setPluginErrorsByNodeId(nextErrors);
      setPluginsLoading(false);
      setLastRefreshedAt(Date.now());
      timer = setTimeout(() => {
        void loadPlugins();
      }, PLUGIN_POLL_MS);
    };

    void loadPlugins();

    return () => {
      cancelled = true;
      pluginGen.current += 1;
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [isAdmin, onlineIdsKey, refreshToken, visible]);

  // 单节点/预览下按关注节点过滤实例，多节点下全量展示
  const scopedInstances = useMemo(() => {
    if (!isAdmin) {
      return instances;
    }
    if (nodes.length === 0) {
      return instances;
    }
    const allowed = new Set(nodes.map((item) => item.id));
    return instances.filter((item) => allowed.has(item.nodeId));
  }, [instances, isAdmin, nodes]);

  const { overall: instanceStatsOverall, byNodeId: instanceStatsByNodeId } = useMemo(
    () => summarizeInstancesByNode(scopedInstances),
    [scopedInstances],
  );

  const pluginSummaryByNodeId = useMemo(() => {
    const out: Record<string, NodePluginSummary> = {};
    for (const node of nodes) {
      out[node.id] = summarizeNodePlugins(pluginsByNodeId[node.id]);
    }
    return out;
  }, [nodes, pluginsByNodeId]);

  const resourceViewsByNodeId = useMemo(() => {
    const out: Record<string, NodeResourceView | undefined> = {};
    for (const [nodeId, entry] of Object.entries(resources.byNodeId)) {
      out[nodeId] = entry.live;
    }
    return out;
  }, [resources.byNodeId]);

  const health = useMemo(() => {
    if (!isAdmin) {
      return collectUserHealth(scopedInstances, instancesError !== undefined);
    }
    return collectAdminHealth({
      nodes,
      instances: scopedInstances,
      pluginsByNodeId,
      pluginErrorsByNodeId,
      resourcesByNodeId: resourceViewsByNodeId,
      hasLoadError: nodesHasError || instancesError !== undefined,
    });
  }, [
    instancesError,
    isAdmin,
    nodes,
    nodesHasError,
    pluginErrorsByNodeId,
    pluginsByNodeId,
    resourceViewsByNodeId,
    scopedInstances,
  ]);

  const refreshAll = useCallback(() => {
    setRefreshToken((value) => value + 1);
    if (isAdmin && pollNodeResources) {
      resources.refreshAll();
    }
  }, [isAdmin, pollNodeResources, resources]);

  // 任务占用解除后，当前概览挂载时就只读刷新可用的实例、插件与资源视图
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const onReleased = () => refreshAll();
    window.addEventListener(TASKS_RELEASED_EVENT, onReleased);
    return () => window.removeEventListener(TASKS_RELEASED_EVENT, onReleased);
  }, [refreshAll]);

  return {
    instances: scopedInstances,
    instancesPhase,
    instancesError,
    instanceSummary,
    instanceStatsOverall,
    instanceStatsByNodeId,
    pluginsByNodeId,
    pluginSummaryByNodeId,
    pluginErrorsByNodeId,
    pluginsLoading,
    resourcesByNodeId: resources.byNodeId,
    resourcesForbidden: resources.forbidden,
    health,
    lastRefreshedAt,
    refreshAll,
    refreshNodeResource: resources.refreshNode,
  };
}
