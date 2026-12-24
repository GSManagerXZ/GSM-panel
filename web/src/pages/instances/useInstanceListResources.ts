import { useEffect, useMemo, useRef, useState } from 'react';
import type { InstanceSummary } from '../../api/instances';
import {
  parseResourceEvent,
  RESOURCES_SUBPROTOCOL,
  resourceSocketUrl,
  type ResourceSample,
} from './detail/streams';
import { instanceResourceKey } from './listModel';

/** 单页并发一次性采样上限：避免运行中实例较多时同时建连过多 WebSocket */
const MAX_CONCURRENT_SNAPSHOTS = 4;
/** 单条一次性采样超时上限：超时即关闭连接并释放槽位，不阻滞其他实例 */
const SNAPSHOT_TIMEOUT_MS = 8_000;

interface SnapshotTarget {
  key: string;
  instanceId: string;
  runId: string;
}

/**
 * 为实例列表当前页中「运行中且支持资源统计」的实例各拉取一次最新资源快照。
 *
 * - 通过既有资源 WebSocket 接收首条有效样本后立即关闭连接，不做持续订阅与自动刷新；
 * - 按 `(refreshNonce, instanceId, runId)` 去重：操作轮询导致的列表静默重读不会反复建连；
 * - 只有用户手动刷新列表（递增 `refreshNonce`）、翻页/筛选进入新实例、或实例启动产生新代次时才拉取一次。
 */
export function useInstanceListResources(
  instances: InstanceSummary[],
  enabled: boolean,
  refreshNonce: number,
): Record<string, ResourceSample> {
  const [snapshots, setSnapshots] = useState<Record<string, ResourceSample>>({});
  const attemptedRef = useRef<Set<string>>(new Set());
  const lastRefreshNonceRef = useRef(refreshNonce);

  const targets = useMemo<SnapshotTarget[]>(() => {
    if (!enabled) {
      return [];
    }
    const list: SnapshotTarget[] = [];
    const seen = new Set<string>();
    for (const instance of instances) {
      const key = instanceResourceKey(instance);
      if (key === null || seen.has(key)) {
        continue;
      }
      seen.add(key);
      list.push({
        key,
        instanceId: instance.id,
        runId: (instance.runId ?? '').trim(),
      });
    }
    return list;
  }, [enabled, instances]);

  // 用稳定签名驱动 effect，避免列表每次轮询生成新数组引用时打断尚未完成的采样
  const targetSignature = useMemo(
    () => targets.map((target) => target.key).join('|'),
    [targets],
  );

  useEffect(() => {
    if (lastRefreshNonceRef.current !== refreshNonce) {
      lastRefreshNonceRef.current = refreshNonce;
      attemptedRef.current.clear();
    }

    if (!enabled || targets.length === 0) {
      return;
    }
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') {
      return;
    }

    const pending = targets.filter(
      (target) => !attemptedRef.current.has(`${refreshNonce}:${target.key}`),
    );
    if (pending.length === 0) {
      return;
    }

    let cancelled = false;
    let cursor = 0;
    let activeCount = 0;
    const activeSockets = new Set<WebSocket>();
    const activeTimers = new Set<number>();

    const pump = () => {
      while (!cancelled && activeCount < MAX_CONCURRENT_SNAPSHOTS && cursor < pending.length) {
        const target = pending[cursor];
        cursor += 1;
        const attemptId = `${refreshNonce}:${target.key}`;
        if (attemptedRef.current.has(attemptId)) {
          continue;
        }
        attemptedRef.current.add(attemptId);
        activeCount += 1;

        let socket: WebSocket;
        try {
          socket = new WebSocket(
            resourceSocketUrl(target.instanceId, target.runId, window.location.href),
            RESOURCES_SUBPROTOCOL,
          );
        } catch {
          activeCount -= 1;
          continue;
        }

        activeSockets.add(socket);
        let settled = false;

        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          window.clearTimeout(timer);
          activeTimers.delete(timer);
          activeSockets.delete(socket);
          try {
            if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
              socket.close();
            }
          } catch {
            // 忽略已关闭套接字的清理异常
          }
          activeCount -= 1;
          if (!cancelled) {
            pump();
          }
        };

        const timer = window.setTimeout(finish, SNAPSHOT_TIMEOUT_MS);
        activeTimers.add(timer);

        socket.onmessage = (message: MessageEvent) => {
          if (cancelled || settled || typeof message.data !== 'string') {
            return;
          }
          const event = parseResourceEvent(message.data);
          if (event === null) {
            return;
          }
          if (event.kind === 'error') {
            finish();
            return;
          }
          if (event.kind !== 'sample') {
            return;
          }
          if (event.runId !== undefined && event.runId !== target.runId) {
            return;
          }
          setSnapshots((previous) => ({
            ...previous,
            [target.key]: event.sample,
          }));
          finish();
        };

        socket.onerror = () => {
          finish();
        };

        socket.onclose = () => {
          finish();
        };
      }
    };

    pump();

    return () => {
      cancelled = true;
      for (const timer of activeTimers) {
        window.clearTimeout(timer);
      }
      activeTimers.clear();
      for (const socket of activeSockets) {
        try {
          socket.close();
        } catch {
          // 忽略卸载清理时的关闭异常
        }
      }
      activeSockets.clear();
    };
    // 依赖 targetSignature 保持引用稳定；targets 与其一一对应
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, refreshNonce, targetSignature]);

  return snapshots;
}
