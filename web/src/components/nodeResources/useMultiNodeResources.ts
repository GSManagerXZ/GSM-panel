import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../../api/http';
import {
  nodeResourcesApi,
  type NodeResourceHistory,
  type NodeResourceView,
} from '../../api/nodeResources';
import { messageOf } from '../../lib/format';
import {
  HISTORY_REFRESH_MS,
  historyRefreshDelay,
  livePollDelay,
  liveRetryDelay,
  readNodeResourceHistory,
  readNodeResourceView,
} from './model';
import type { NodeResourcePhase } from './useNodeResources';

export interface MultiNodeResourceEntry {
  live: NodeResourceView | undefined;
  livePhase: NodeResourcePhase;
  liveError: string | undefined;
  history: NodeResourceHistory | undefined;
  historyPhase: NodeResourcePhase;
  historyError: string | undefined;
  updatedAt: number | undefined;
}

export interface UseMultiNodeResourcesOptions {
  /** 仅超级管理允许为 true；普通用户必须传 false，绝不发任何节点资源请求 */
  enabled: boolean;
  /** 已登记节点 ID 列表 */
  nodeIds: readonly string[];
  /** 是否同时拉取 24 小时历史用于卡片趋势线；默认 true */
  includeHistory?: boolean;
}

export interface UseMultiNodeResourcesResult {
  byNodeId: Readonly<Record<string, MultiNodeResourceEntry>>;
  /** 401/403 失权后停止全部自动轮询 */
  forbidden: boolean;
  /** 触发全量重新拉取 */
  refreshAll: () => void;
  /** 仅刷新指定单个节点 */
  refreshNode: (nodeId: string) => void;
}

const MAX_CONCURRENCY = 6;

function emptyEntry(): MultiNodeResourceEntry {
  return {
    live: undefined,
    livePhase: 'loading',
    liveError: undefined,
    history: undefined,
    historyPhase: 'loading',
    historyError: undefined,
    updatedAt: undefined,
  };
}

/**
 * 多节点实时资源与历史轮询：
 * - 统一受控并发（最多 6 路），避免多节点大卡片同时触发连接风暴；
 * - 按各节点独立状态调度（在线约 5s，离线/维护 30s，unsupported 停止自动实时轮询）；
 * - 页面隐藏或组件卸载立即停表并中止在飞请求；
 * - 401/403 立即停表清空宿主指标；单节点 404 仅停该节点轮询。
 */
export function useMultiNodeResources({
  enabled,
  nodeIds,
  includeHistory = true,
}: UseMultiNodeResourcesOptions): UseMultiNodeResourcesResult {
  const normalizedIds = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const raw of nodeIds) {
      const id = raw.trim();
      if (id !== '' && !seen.has(id)) {
        seen.add(id);
        list.push(id);
      }
    }
    return list;
  }, [nodeIds]);
  const idsKey = normalizedIds.join('\0');

  const [byNodeId, setByNodeId] = useState<Record<string, MultiNodeResourceEntry>>({});
  const [forbidden, setForbidden] = useState(false);
  const [visible, setVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  const [refreshToken, setRefreshToken] = useState(0);
  const singleRefreshRef = useRef<((nodeId: string) => void) | null>(null);

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    const onChange = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);

  useEffect(() => {
    const ids = idsKey === '' ? [] : idsKey.split('\0');
    if (!enabled || ids.length === 0) {
      singleRefreshRef.current = null;
      setByNodeId({});
      setForbidden(false);
      return;
    }

    // 保留仍存在节点的快照，移除已删除节点，新增节点进入 loading
    setByNodeId((prev) => {
      const next: Record<string, MultiNodeResourceEntry> = {};
      for (const id of ids) {
        next[id] = prev[id] ?? emptyEntry();
      }
      return next;
    });

    if (!visible) {
      return;
    }

    let cancelled = false;
    let authBlocked = false;
    let activeRequests = 0;
    const queue: Array<() => void> = [];

    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const controllers = new Map<string, AbortController>();
    const inFlight = new Set<string>();
    const failures = new Map<string, number>();
    const missingNodes = new Set<string>();

    const updateNode = (
      nodeId: string,
      patch: (prev: MultiNodeResourceEntry) => MultiNodeResourceEntry,
    ) => {
      if (cancelled) {
        return;
      }
      setByNodeId((prev) => {
        if (!(nodeId in prev) && !ids.includes(nodeId)) {
          return prev;
        }
        return {
          ...prev,
          [nodeId]: patch(prev[nodeId] ?? emptyEntry()),
        };
      });
    };

    const stopAll = () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
      for (const controller of controllers.values()) {
        controller.abort();
      }
      controllers.clear();
      queue.length = 0;
    };

    const stopForAuth = () => {
      authBlocked = true;
      stopAll();
      setForbidden(true);
      setByNodeId({});
    };

    const pumpQueue = () => {
      while (!cancelled && !authBlocked && activeRequests < MAX_CONCURRENCY && queue.length > 0) {
        const nextTask = queue.shift();
        if (nextTask !== undefined) {
          activeRequests += 1;
          nextTask();
        }
      }
    };

    const enqueue = (run: (done: () => void) => void) => {
      if (cancelled || authBlocked) {
        return;
      }
      queue.push(() => {
        let finished = false;
        const done = () => {
          if (finished) {
            return;
          }
          finished = true;
          activeRequests = Math.max(0, activeRequests - 1);
          pumpQueue();
        };
        run(done);
      });
      pumpQueue();
    };

    const scheduleKey = (key: string, delay: number | null, task: () => void) => {
      const existing = timers.get(key);
      if (existing !== undefined) {
        clearTimeout(existing);
        timers.delete(key);
      }
      if (cancelled || authBlocked || delay === null) {
        return;
      }
      timers.set(
        key,
        setTimeout(() => {
          timers.delete(key);
          task();
        }, delay),
      );
    };

    const fetchLive = (nodeId: string) => {
      const key = `live:${nodeId}`;
      if (cancelled || authBlocked || missingNodes.has(nodeId) || inFlight.has(key)) {
        return;
      }
      inFlight.add(key);
      enqueue((done) => {
        if (cancelled || authBlocked || missingNodes.has(nodeId)) {
          inFlight.delete(key);
          done();
          return;
        }
        const controller = new AbortController();
        controllers.set(key, controller);
        void (async () => {
          let nextDelay: number | null = liveRetryDelay(failures.get(key) ?? 0);
          try {
            const raw = await nodeResourcesApi.get(nodeId, controller.signal);
            if (cancelled || controller.signal.aborted || authBlocked) {
              return;
            }
            const parsed = readNodeResourceView(raw);
            if (parsed === null) {
              throw new Error('节点资源接口返回的内容无法识别');
            }
            failures.set(key, 0);
            updateNode(nodeId, (prev) => ({
              ...prev,
              live: parsed,
              livePhase: 'ready',
              liveError: undefined,
              updatedAt: Date.now(),
            }));
            setForbidden(false);
            nextDelay = livePollDelay(parsed.state);
          } catch (error: unknown) {
            if (cancelled || controller.signal.aborted || authBlocked) {
              return;
            }
            if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
              stopForAuth();
              nextDelay = null;
            } else if (error instanceof ApiError && error.status === 404) {
              missingNodes.add(nodeId);
              updateNode(nodeId, (prev) => ({
                ...prev,
                live: undefined,
                history: undefined,
                livePhase: 'error',
                liveError: '节点已不在登记名册中',
                historyPhase: 'error',
                historyError: '节点已不在登记名册中',
              }));
              nextDelay = null;
            } else {
              const count = (failures.get(key) ?? 0) + 1;
              failures.set(key, count);
              updateNode(nodeId, (prev) => ({
                ...prev,
                livePhase: 'error',
                liveError: messageOf(error),
              }));
              nextDelay = liveRetryDelay(count);
            }
          } finally {
            inFlight.delete(key);
            if (controllers.get(key) === controller) {
              controllers.delete(key);
            }
            done();
            if (!cancelled && !authBlocked && !missingNodes.has(nodeId) && nextDelay !== null) {
              scheduleKey(key, nextDelay, () => fetchLive(nodeId));
            }
          }
        })();
      });
    };

    const fetchHistory = (nodeId: string) => {
      if (!includeHistory) {
        return;
      }
      const key = `history:${nodeId}`;
      if (cancelled || authBlocked || missingNodes.has(nodeId) || inFlight.has(key)) {
        return;
      }
      inFlight.add(key);
      enqueue((done) => {
        if (cancelled || authBlocked || missingNodes.has(nodeId)) {
          inFlight.delete(key);
          done();
          return;
        }
        const controller = new AbortController();
        controllers.set(key, controller);
        void (async () => {
          let nextDelay: number | null = historyRefreshDelay(failures.get(key) ?? 0);
          try {
            const raw = await nodeResourcesApi.history(nodeId, controller.signal);
            if (cancelled || controller.signal.aborted || authBlocked) {
              return;
            }
            const parsed = readNodeResourceHistory(raw);
            if (parsed === null) {
              throw new Error('节点历史资源接口返回的内容无法识别');
            }
            failures.set(key, 0);
            updateNode(nodeId, (prev) => ({
              ...prev,
              history: parsed,
              historyPhase: 'ready',
              historyError: undefined,
            }));
            nextDelay = HISTORY_REFRESH_MS;
          } catch (error: unknown) {
            if (cancelled || controller.signal.aborted || authBlocked) {
              return;
            }
            if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
              stopForAuth();
              nextDelay = null;
            } else if (error instanceof ApiError && error.status === 404) {
              missingNodes.add(nodeId);
              nextDelay = null;
            } else {
              const count = (failures.get(key) ?? 0) + 1;
              failures.set(key, count);
              updateNode(nodeId, (prev) => ({
                ...prev,
                historyPhase: 'error',
                historyError: messageOf(error),
              }));
              nextDelay = historyRefreshDelay(count);
            }
          } finally {
            inFlight.delete(key);
            if (controllers.get(key) === controller) {
              controllers.delete(key);
            }
            done();
            if (!cancelled && !authBlocked && !missingNodes.has(nodeId) && nextDelay !== null) {
              scheduleKey(key, nextDelay, () => fetchHistory(nodeId));
            }
          }
        })();
      });
    };

    singleRefreshRef.current = (nodeId: string) => {
      if (cancelled || authBlocked || !ids.includes(nodeId)) {
        return;
      }
      missingNodes.delete(nodeId);
      fetchLive(nodeId);
      if (includeHistory) {
        fetchHistory(nodeId);
      }
    };

    // 先把所有节点实时快照入队，随后再拉历史，确保大卡片首屏数字最快渲染
    for (const id of ids) {
      fetchLive(id);
    }
    if (includeHistory) {
      for (const id of ids) {
        fetchHistory(id);
      }
    }

    return () => {
      cancelled = true;
      singleRefreshRef.current = null;
      stopAll();
    };
  }, [enabled, idsKey, includeHistory, refreshToken, visible]);

  const refreshAll = useCallback(() => {
    setForbidden(false);
    setRefreshToken((value) => value + 1);
  }, []);

  const refreshNode = useCallback((nodeId: string) => {
    singleRefreshRef.current?.(nodeId);
  }, []);

  return {
    byNodeId,
    forbidden,
    refreshAll,
    refreshNode,
  };
}
